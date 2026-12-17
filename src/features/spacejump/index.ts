/**
 * Y07 · Space jump (T5). Teleport 30 km straight up: black sky, stars at noon, a thin blue line on a curved horizon,
 * the whole world below (the orbital ground: U02's map colours on a curved 131 km mesh + a skirt to the limb). Then
 * fall: skydive (C07) through thickening air, or dive a jet at Mach 3 glowing with re-entry plasma; ⏩ warp ×4 to 3 km;
 * hit the ground faster than 400 m/s = an orbital strike. Files: SpaceJump.ts (the system), OrbitalGround.ts +
 * orbitWorker.ts (the planet), Limb.ts (the blue line), Plasma.ts (re-entry), air.ts (ρ(h)), config.ts.
 * Docs: docs/part4/Y07.md, endpoint fragment public/endpoint/features/Y07.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { SJ } from './config';
import { JETS, SpaceJumpSystem, type JetType } from './SpaceJump';

const NAME = 'spacejump';
let sys: SpaceJumpSystem | null = null;
let ctxRef: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['Y07'],
  slot: 'postCamera',
  order: 60, // after the teleport (50), before the director (100)
  create(ctx) {
    ctxRef = ctx;
    const s = (sys = new SpaceJumpSystem(ctx));
    const inp = ctx.input;
    // Enter (core's skip key) is read as a rising edge in uiUpdate; the pad gets a button per mode, live only up there
    inp.registerAction('spacejump.warp', { label: 'Space jump: time warp ×4 to 3 km (also Enter)', pad: ['HORN'], modes: ['foot'], when: () => s.warpable });
    inp.registerAction('spacejump.warpJet', { label: 'Space dive: time warp ×4 to 3 km (also Enter)', pad: ['SPECIAL3'], modes: ['plane'], when: () => s.warpable });
    const M = ['foot', 'plane'] as const;
    ctx.ui.addButton({
      id: 'spacejump.warp', slot: 'r6', label: 'WARP', icon: '⏩', modes: M, touchOnly: true, priority: 8,
      visible: () => s.warpable, onPress: () => void s.setWarp(!s.warp),
    });
    const chip = ctx.ui.addButton({ id: 'spacejump.alt', slot: 'chip', label: '', icon: '🚀', modes: 'all', priority: 7, visible: () => s.session && s.altitude > SJ.warpFloor, onPress: () => void s.setWarp(!s.warp) });
    s.setChip(chip);
    return s;
  },
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'space [jump | jet <viper|hammerhead|wraith>] [over <place | X Z>] [then <command>] · teleport 30 km straight up (on foot you skydive, ' +
  'a plane keeps flying, "jet" = a fighter nose 60° down at 200 m/s, afterburner lit); the curved planet, black sky, stars at noon; ' +
  '"then" runs a command on arrival (space jet wraith over arch then target arch) · space status';

type Target = { ax: number; az: number; name: string };

function placeOf(ctx: GameContext, words: string[]): Target | string {
  if (!words.length) return 'error: over <place | X Z>';
  const w = words[0] === 'at' ? words.slice(1) : words;
  if (w.length >= 2 && Number.isFinite(Number(w[0])) && Number.isFinite(Number(w[1]))) return { ax: Number(w[0]), az: Number(w[1]), name: `${w[0]} ${w[1]}` };
  const tp = ctx.features.teleport;
  const d = tp?.resolve(w.join(' '));
  if (d) return { ax: d.ax, az: d.az, name: d.name };
  const t = ctx.commands.findTarget(w);
  if (t) return { ax: t.x, az: t.z, name: t.name };
  return `error: no place called "${w.join(' ')}" (try "places")`;
}

function spaceCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: space jump is off (?no=spacejump)';
  const words = args.slice();
  const ti = words.indexOf('then');
  const after = ti >= 0 ? words.splice(ti).slice(1).join(' ') : '';
  const sub = words[0] ?? 'jump';
  if (sub === 'status' || sub === 'state') return JSON.stringify(s.state());
  if (sub === 'warp') return s.setWarp(words[1] !== 'off');
  let kind: 'jump' | 'jet' = 'jump';
  let jet: JetType | null = null;
  let i = 0;
  if (sub === 'jump' || sub === 'dive' || sub === 'skydive') i = 1;
  else if (sub === 'jet' || (JETS as readonly string[]).includes(sub)) {
    kind = 'jet';
    const t = sub === 'jet' ? words[1] : sub;
    jet = (JETS as readonly string[]).includes(t ?? '') ? (t as JetType) : 'wraith';
    i = sub === 'jet' && t && (JETS as readonly string[]).includes(t) ? 2 : 1;
  }
  let at: Target | null = null;
  const rest = words.slice(i);
  if (rest[0] === 'over' || rest[0] === 'above' || rest[0] === 'at') {
    const r = placeOf(ctx, rest.slice(1));
    if (typeof r === 'string') return r;
    at = r;
  } else if (rest.length) return `error: ${DOC}`;
  return s.start(kind, jet, at, after || undefined);
}

registerAgentCommand('space', (args, _raw, ctx) => spaceCommand(args, ctx), DOC, { feature: NAME, aliases: ['spacejump'] });
registerAgentCommand(
  'warp',
  (args) => (sys ? sys.setWarp(args[0] !== 'off') : 'error: space jump is off'),
  `warp on|off · time ×${SJ.warpScale} while falling above ${SJ.warpFloor} m in a space jump (released at ${SJ.warpFloor} m or on any crash)`,
  { feature: NAME },
);
registerAgentState(NAME, () => sys?.state() ?? { session: false });

// ─────────────────────────────── god menu + Codex ───────────────────────────────
const run = (cmd: string): void => {
  const ctx = ctxRef;
  if (!ctx) return;
  const out = ctx.commands.run(cmd);
  if (typeof out === 'string') ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
};
registerGodItem({ id: 'spacejump.jump', tab: 'world', section: 'Space', label: 'Space jump (30 km, skydive)', icon: '🚀', feature: NAME, kind: 'button', command: 'space jump', onPress: () => run('space jump') });
registerGodItem({
  id: 'spacejump.jet', tab: 'world', section: 'Space', label: 'Space dive in a jet', icon: '✈', feature: NAME, kind: 'choice',
  options: JETS.map((j) => ({ value: j, label: j[0].toUpperCase() + j.slice(1) })),
  get: () => 'wraith',
  set: (v) => run(`space jet ${String(v)}`),
  command: 'space jet wraith',
});
registerGodItem({
  id: 'spacejump.strike', tab: 'world', section: 'Space', label: 'Orbital strike on the nearest wonder', icon: '☄', feature: NAME, kind: 'button',
  command: 'space jet wraith over wonder then target wonder', onPress: () => run('space jet wraith over wonder then target wonder'),
});
registerGodItem({
  id: 'spacejump.warp', tab: 'world', section: 'Space', label: `Time warp ×${SJ.warpScale} (falling above ${SJ.warpFloor / 1000} km)`, icon: '⏩', feature: NAME, kind: 'toggle',
  get: () => !!sys?.warp,
  set: (v) => void sys?.setWarp(!!v),
  command: 'warp on',
});

registerCodex({
  id: 'Y07',
  title: 'Space jump',
  pitch: 'See the whole world from 30 km, then fall into it.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Teleport → arrival 🚀 Space (any place) or Tab → World → Space · falling above 3 km: Enter = time warp ×4 · skydive keys as usual (Space wingsuit, G chute) · a jet: W/S pitch, Shift afterburner',
    pad: 'GOD → Teleport → 🚀 Space / GOD → World → Space · warp: L3 on foot, D-pad ↑ in a jet (above 3 km)',
    phone: '☰ GOD → Teleport → 🚀 Space · ⏩ WARP button (right column) while above 3 km · the 🚀 chip shows height and Mach',
  },
  actions: ['spacejump.warp', 'spacejump.warpJet'],
  tryIt: 'space jet wraith over wonder then target wonder',
  caption: { pc: 'Tab → Teleport → 🚀 Space', pad: 'GOD → Teleport → 🚀 Space', phone: '☰ → Teleport → 🚀 Space' },
  icon: '🚀',
});
