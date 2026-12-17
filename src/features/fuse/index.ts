/**
 * T6-N12 · Fuse: draw with your tyres in explosive cord, then light it. Detcord (400 m/s trench), slow fuse (a
 * fizzing spark you can race), thermite (a melt line that splits cars and sags buildings). Close a loop = a RING
 * charge: everything inside jumps. `fuse write "BOOM"` lays words. Feature 'fuse', `ctx.features.fuse`.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import './config';
import './types';
import { FUSE_DOC, FuseSystem } from './Fuse';

let sys: FuseSystem | null = null;
let live: GameContext | null = null;
let word = 'BOOM';
let wordSize = 250;

registerFeature({
  name: 'fuse',
  ids: ['T6-N12'],
  slot: 'postVehicle',
  order: 10,
  create: (ctx) => {
    live = ctx;
    sys = new FuseSystem(ctx);
    return sys;
  },
});

/** The raw words after the command name (the text of `fuse write` keeps its case and quotes). */
function rawArgs(args: string[], raw: string): string[] {
  const w = raw.trim().split(/\s+/);
  const i = w.findIndex((x) => x.toLowerCase() === 'fuse');
  return i >= 0 ? w.slice(i + 1) : args;
}

registerAgentCommand('fuse', (args, raw) => (sys ? sys.command(rawArgs(args, raw ?? '')) : 'error: fuse not created'), FUSE_DOC, { feature: 'fuse', aliases: ['cord'] });
registerAgentState('fuse', () => (sys ? sys.stats : null));

registerCodex({
  id: 'T6-N12', title: 'Fuse', category: 'Weapons', feature: 'fuse',
  pitch: 'Draw with your tyres in explosive cord. Then light it. Hold FIRE and your rear tyres lay a fat red-and-white cord wherever you drive: round a tower, across a bridge, in donuts on a roundabout, up a wall. Tap FIRE to tie a knot charge into it. ALT lights the end: a white-hot spark races along everything you drew and the line goes up behind it. Detcord rips at 400 m/s, a trench of craters under a 20 m curtain of dirt; the slow fuse crawls at 14 m/s with a crackling sparkler, setting grass and roofs alight, and you can race it; thermite creeps at 5 m/s, melts a glowing trench, cuts parked cars in half and drops the buildings it crosses. Close a loop and it becomes a RING charge: when the flame closes the ring, everything inside jumps 20 m at once and the ground drops into a crater the shape of your drawing. Long lines get an overhead shot first: your scribble from 300 m up, then the spark draws it in white light.',
  controls: {
    pc: 'Weapon wheel (hold Z) ▸ Fuse · Detcord / Slow fuse / Thermite · hold FIRE (left mouse / J) = lay cord while you move · tap FIRE = knot charge · ALT (right mouse / I) = light the nearest end, ALT twice = both ends, hold ALT 1 s = cut the cord · mouse wheel / [ ] change cord · God menu ▸ World ▸ Fuse',
    pad: 'FIRE hold = lay · FIRE tap = knot · ALT = light (twice = both ends, hold = cut) · WHEEL = change cord',
    phone: 'FIRE hold = lay · FIRE tap = knot · ALT = light (double-tap = both ends, long-press = cut) · the weapon chip shows the cord left',
  },
  tryIt: 'teleport downtown; fuse ring here radius 120 kind det; fuse light all',
});

const god = (cmd: string | (() => string)) => () => {
  if (!live) return;
  const c = typeof cmd === 'string' ? cmd : cmd();
  live.events.emit('toast', { text: live.commands.run(c).replace(/^error: /, '⚠️ ').slice(0, 160), ms: 2600 });
};
registerGodItem({ id: 'fuse.det', tab: 'weapons', section: 'Fuse', label: 'Detcord (400 m/s)', icon: '🧨', feature: 'fuse', kind: 'button', onPress: god('fuse det'), command: 'fuse det' });
registerGodItem({ id: 'fuse.slow', tab: 'weapons', section: 'Fuse', label: 'Slow fuse (race the spark)', icon: '🎇', feature: 'fuse', kind: 'button', onPress: god('fuse slow'), command: 'fuse slow' });
registerGodItem({ id: 'fuse.thermite', tab: 'weapons', section: 'Fuse', label: 'Thermite (melts cars and columns)', icon: '🔥', feature: 'fuse', kind: 'button', onPress: god('fuse thermite'), command: 'fuse thermite' });
registerGodItem({ id: 'fuse.lightall', tab: 'world', section: 'Fuse', label: 'Light every cord', icon: '🔥', feature: 'fuse', kind: 'button', onPress: god('fuse light all'), command: 'fuse light all' });
registerGodItem({ id: 'fuse.ring', tab: 'world', section: 'Fuse', label: 'Draw a ring around here (300 m)', icon: '⭕', feature: 'fuse', kind: 'button', onPress: god('fuse ring here radius 150 kind det'), command: 'fuse ring here radius 150 kind det' });
registerGodItem({
  id: 'fuse.word', tab: 'world', section: 'Fuse', label: 'Word to write', icon: '🔤', feature: 'fuse', kind: 'choice',
  options: ['BOOM', 'GCA', 'KABOOM', 'HI', 'WOW!', 'BYE'].map((w) => ({ value: w, label: w })),
  get: () => word, set: (v) => (word = String(v)),
});
registerGodItem({ id: 'fuse.wordsize', tab: 'world', section: 'Fuse', label: 'Letter size (m)', icon: '📏', feature: 'fuse', kind: 'slider', min: 60, max: 600, step: 10, get: () => wordSize, set: (v) => (wordSize = Number(v) || 250) });
registerGodItem({ id: 'fuse.write', tab: 'world', section: 'Fuse', label: 'Write the word here', icon: '✍️', feature: 'fuse', kind: 'button', onPress: god(() => `fuse write "${word}" here size ${wordSize}`), command: 'fuse write "BOOM" here size 250' });
registerGodItem({ id: 'fuse.clear', tab: 'world', section: 'Fuse', label: 'Clear cords', icon: '🧹', feature: 'fuse', kind: 'button', onPress: god('fuse clear'), command: 'fuse clear' });
