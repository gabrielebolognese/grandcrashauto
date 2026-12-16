/**
 * T2-N01 · Wrath brush (T2). Paint DESTRUCTION onto the world: draw strokes on the ground (mouse, pad cursor, finger,
 * or a line on the god map), rings, spirals or WORDS, pick one of eight powers and unleash it: the power runs along
 * each stroke as a travelling front (Rift, Firewall, Lightning fence, Meteor stitch, Tornado path, Force wall,
 * Sinkholes, Airstrike). After each unleash the Signature pulls the camera high over the scar.
 * Files: Wrath.ts (system: queue, batches, runners), powers.ts (the eight powers, owner APIs duck-typed + fallbacks),
 * Stroke.ts (ABSOLUTE polylines, simplify, words from G05's font), Preview.ts (the ONE ribbon mesh), Brush.ts (modal
 * tool, G05's BrushCam), Panel.ts + wrath.css, Signature.ts, Sound.ts, commands.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { registerWrathCommands } from './commands';
import './config';
import { POWERS, powerDef, type PowerId } from './Stroke';
import { Wrath, type WrathApi } from './Wrath';

declare module '../../game/features' {
  interface FeatureMap {
    wrath: WrathApi;
  }
}

const NAME = 'wrath';
let sys: Wrath | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N01'],
  slot: 'postCamera',
  create: (ctx: GameContext) => {
    sys = new Wrath(ctx);
    ctx.features.wrath = sys;
    return sys;
  },
});

registerWrathCommands(() => sys);

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

registerCodex({
  id: 'T2-N01',
  title: 'Wrath brush',
  pitch: 'Draw it. Release it. Watch the world obey: rifts, firewalls, lightning fences, meteors, tornadoes, force walls, sinkholes and airstrikes run along what you draw, even words.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: '; (ò) or Tab → Chaos → Wrath brush · left drag on the ground = draw · 1–8 power · [ ] width · − = speed · Enter = unleash · Backspace = undo · T = type a word (Enter stamps it) · G = auto unleash · right drag orbit · wheel zoom · WASD pan · Esc close',
    pad: 'GOD → Chaos → Wrath brush · left stick = cursor · right stick = orbit / zoom · RT hold = draw · LB / RB = power · D-pad ↑↓ width · ←→ speed · A = unleash · B = undo / close · Y = stamp the word',
    phone: '☰ GOD → Chaos → Wrath brush · one finger draws, two fingers pan / pinch · power chips, width / speed sliders, ⌨ word, red UNLEASH · on the map: draw a line (long-press + drag) → Rift / Firewall / …',
  },
  actions: ['wrath.toggle'],
  tryIt: 'car; teleport highway; wait 1; wrath power rift; wrath ahead 500 across; wrath go',
  caption: {
    pc: 'A rift opens 500 m ahead: floor it and jump the gap',
    pad: 'A rift opens 500 m ahead: floor it and jump the gap',
    phone: 'A rift opens 500 m ahead: floor it and jump the gap',
  },
  icon: '⚡',
});

// ── god menu: Chaos → Wrath brush ──
const SECTION = 'Wrath brush';
const toast = (ctx: GameContext | null, text: string) => ctx?.events.emit('toast', { text: text.replace(/^error: /, ''), ms: 2200 });
const run = (cmd: string) => {
  const ctx = sysCtx();
  if (!ctx) return;
  // the god menu closes first (input unblocks), then the front starts
  setTimeout(() => toast(ctx, ctx.commands.run(cmd)), 60);
};
function sysCtx(): GameContext | null {
  return sys ? sys.ctx : null;
}

registerGodItem({
  id: 'wrath.open', tab: 'chaos', section: SECTION, label: 'Wrath brush', icon: '⚡', feature: NAME, kind: 'button',
  // deferred: the god menu closes first (input unblocks), then the brush takes the camera
  onPress: () => setTimeout(() => toast(sysCtx(), sys?.open() ?? ''), 60),
  command: 'wrath open',
});
registerGodItem({
  id: 'wrath.power', tab: 'chaos', section: SECTION, label: 'Wrath power', icon: '🌋', feature: NAME, kind: 'choice',
  options: POWERS.map((p) => ({ value: p.id, label: `${p.icon} ${p.label}` })),
  get: () => sys?.power ?? 'rift',
  set: (v) => sys?.setPower(String(v) as PowerId),
  command: 'wrath power rift',
});
registerGodItem({
  id: 'wrath.ahead', tab: 'chaos', section: SECTION, label: 'Rift ahead 600 m', icon: '🌋', feature: NAME, kind: 'button',
  onPress: () => run('wrath rift ahead 600 across; wrath go'),
  command: 'wrath rift ahead 600 across; wrath go',
});
registerGodItem({
  id: 'wrath.ring', tab: 'chaos', section: SECTION, label: 'Ring of fire around me', icon: '🔥', feature: NAME, kind: 'button',
  onPress: () => run('wrath fire ring 140; wrath go'),
  command: 'wrath fire ring 140; wrath go',
});
registerGodItem({
  id: 'wrath.word', tab: 'chaos', section: SECTION, label: 'Write my name in meteors', icon: '☄️', feature: NAME, kind: 'button',
  onPress: () => run(`wrath meteors word "${sys?.settings.word || 'BOOM'}" size 160; wrath go`),
  command: 'wrath meteors word "BOOM" size 160; wrath go',
});
registerGodItem({
  id: 'wrath.sign', tab: 'chaos', section: SECTION, label: 'Wrath: the Signature shot', icon: '📸', feature: NAME, kind: 'toggle',
  get: () => sys?.settings.sign ?? true,
  set: (v) => sys?.setting('sign', !!v),
  command: 'wrath sign on',
});
registerGodItem({
  id: 'wrath.stop', tab: 'chaos', section: SECTION, label: 'Stop every wrath front', icon: '✋', feature: NAME, kind: 'button',
  onPress: () => toast(sysCtx(), sys?.stop() ?? ''),
  command: 'wrath stop',
});

// ── U02 map: line actions (Meteor rain stays F04's map action; Strafe / Artillery are theirs) ──
const MAP_POWERS: { id: string; power: PowerId; order: number; aliases: string[] }[] = [
  { id: 'line.rift', power: 'rift', order: 20, aliases: ['rift', 'fault'] },
  { id: 'line.firewall', power: 'fire', order: 21, aliases: ['firewall', 'fire'] },
  { id: 'line.lightning', power: 'lightning', order: 22, aliases: ['lightningfence', 'fence'] },
  { id: 'line.tornado', power: 'tornado', order: 23, aliases: ['tornadopath', 'tornado'] },
  { id: 'line.force', power: 'force', order: 24, aliases: ['forcewall', 'force'] },
  { id: 'line.sinkholes', power: 'sinkholes', order: 25, aliases: ['sinkholes', 'sinkhole'] },
];
for (const m of MAP_POWERS) {
  const d = powerDef(m.power);
  registerMapAction({
    id: m.id,
    label: (t: MapTarget) => (t.points && t.points.length >= 2 ? d.label : null),
    icon: d.icon,
    targets: ['line'],
    feature: NAME,
    order: m.order,
    tone: 'danger',
    toast: 'all',
    aliases: m.aliases,
    doc: `wrath brush: ${d.blurb} (the front runs from the first point at the brush speed)`,
    run: (t: MapTarget) => {
      const w = sys;
      if (!w) return 'error: the wrath brush is off';
      const pts = t.points ?? [];
      if (pts.length < 2) return 'error: draw a line first';
      const flat: number[] = [];
      for (const p of pts) flat.push(p.ax, p.az);
      const r = w.add(flat, { power: m.power, width: powerDef(m.power).defW });
      if (r.startsWith('error')) return r;
      return w.unleash();
    },
  });
}
